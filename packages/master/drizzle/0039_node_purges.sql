CREATE TABLE `node_purges` (
	`node_id` text NOT NULL,
	`project_id` text NOT NULL,
	`slug` text NOT NULL,
	`created_at` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	PRIMARY KEY(`node_id`, `project_id`),
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE cascade
);
