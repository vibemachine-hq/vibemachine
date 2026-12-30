CREATE TABLE `project_file_copies` (
	`project_id` text NOT NULL,
	`node_id` text NOT NULL,
	`state` text NOT NULL,
	`rev` text,
	`bytes` integer DEFAULT 0 NOT NULL,
	`bytes_done` integer DEFAULT 0 NOT NULL,
	`bytes_total` integer DEFAULT 0 NOT NULL,
	`error` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`project_id`, `node_id`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `project_file_copies_node_idx` ON `project_file_copies` (`node_id`);--> statement-breakpoint
CREATE TABLE `project_file_uploads` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`path` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text,
	`executable` integer,
	`source` text,
	`received` integer DEFAULT 0 NOT NULL,
	`created_by` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_file_uploads_path_idx` ON `project_file_uploads` (`project_id`,`path`);--> statement-breakpoint
CREATE TABLE `project_files` (
	`project_id` text NOT NULL,
	`path` text NOT NULL,
	`type` text NOT NULL,
	`size` integer DEFAULT 0 NOT NULL,
	`sha256` text,
	`executable` integer DEFAULT false NOT NULL,
	`target` text,
	`added_at` text NOT NULL,
	`added_by` text NOT NULL,
	PRIMARY KEY(`project_id`, `path`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `project_files_content_idx` ON `project_files` (`project_id`,`sha256`);