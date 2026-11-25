CREATE TABLE `mcp_checks` (
	`name` text NOT NULL,
	`node_id` text NOT NULL,
	`ok` integer NOT NULL,
	`tools` text NOT NULL,
	`schema_tokens` integer NOT NULL,
	`ms` integer NOT NULL,
	`error` text,
	`skipped_env` text NOT NULL,
	`checked_at` text NOT NULL,
	PRIMARY KEY(`name`, `node_id`),
	FOREIGN KEY (`name`) REFERENCES `mcp_catalog`(`name`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE cascade
);
