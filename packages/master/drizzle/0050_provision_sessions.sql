CREATE TABLE `provision_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`probe_id` text NOT NULL,
	`status` text NOT NULL,
	`run_id` text,
	`plan` text,
	`rejection` text,
	`node_id` text,
	`report` text,
	`error` text,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`ended_at` text
);
