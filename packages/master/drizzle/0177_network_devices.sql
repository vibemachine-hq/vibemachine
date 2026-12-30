CREATE TABLE `network_devices` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`name` text NOT NULL,
	`host` text NOT NULL,
	`port` integer NOT NULL,
	`username` text DEFAULT '' NOT NULL,
	`credential` text,
	`notes` text DEFAULT '' NOT NULL,
	`allowed_projects` text DEFAULT '[]' NOT NULL,
	`all_projects` integer DEFAULT false NOT NULL,
	`online` integer,
	`last_seen_at` text,
	`lock_run_id` text,
	`owner_use` text,
	FOREIGN KEY (`lock_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null
);
