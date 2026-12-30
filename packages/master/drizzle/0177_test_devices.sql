CREATE TABLE `test_devices` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`name` text NOT NULL,
	`connection` text NOT NULL,
	`credential` text,
	`labels` text DEFAULT '[]' NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	`allowed_projects` text DEFAULT '[]' NOT NULL,
	`all_projects` integer DEFAULT false NOT NULL,
	`facts` text,
	`facts_at` text,
	`online` integer,
	`last_seen_at` text,
	`lock_run_id` text,
	`owner_use` text,
	FOREIGN KEY (`lock_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null
);
