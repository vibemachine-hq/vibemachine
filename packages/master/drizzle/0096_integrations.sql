CREATE TABLE `integrations` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`provider` text NOT NULL,
	`kinds` text NOT NULL,
	`url` text,
	`auth` text NOT NULL,
	`settings` text NOT NULL,
	`capabilities` text NOT NULL,
	`detected_at` text,
	`last_test` text,
	`allowed_projects` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`mcp` text NOT NULL,
	`health` text NOT NULL,
	`source` text NOT NULL,
	`migrated_table` text,
	`migrated_key` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `integrations_name_key_uq` ON `integrations` (`name_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `integrations_migrated_uq` ON `integrations` (`migrated_table`,`migrated_key`);