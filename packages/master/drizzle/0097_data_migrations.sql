CREATE TABLE `data_migrations` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`infrastructure` integer DEFAULT false NOT NULL,
	`status` text NOT NULL,
	`backup` text,
	`applied_at` text NOT NULL,
	`rolled_back_at` text
);
