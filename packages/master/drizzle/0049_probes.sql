CREATE TABLE `probes` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`hostname` text NOT NULL,
	`arch` text NOT NULL,
	`os` text NOT NULL,
	`version` text NOT NULL,
	`hash` text NOT NULL,
	`provision_token_id` text NOT NULL,
	`inventory` text,
	`created_at` text NOT NULL,
	`last_seen_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `probes_hash_unique` ON `probes` (`hash`);