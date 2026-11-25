CREATE TABLE `usage_buckets` (
	`minute` text NOT NULL,
	`project_id` text NOT NULL,
	`account_id` text DEFAULT '' NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`input` integer DEFAULT 0 NOT NULL,
	`output` integer DEFAULT 0 NOT NULL,
	`cache_read` integer DEFAULT 0 NOT NULL,
	`cache_write` integer DEFAULT 0 NOT NULL,
	`reasoning` integer DEFAULT 0 NOT NULL,
	`requests` integer DEFAULT 0 NOT NULL,
	`cost_usd` real DEFAULT 0 NOT NULL,
	PRIMARY KEY(`minute`, `project_id`, `account_id`, `provider`, `model`)
);
--> statement-breakpoint
CREATE INDEX `usage_buckets_minute_ix` ON `usage_buckets` (`minute`);