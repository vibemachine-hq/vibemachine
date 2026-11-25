ALTER TABLE `mcp_catalog` ADD `scope` text DEFAULT 'global' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `project_id` text;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `install` text;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `headers` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `enabled` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `tool_allowlist` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `resources` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `notes` text DEFAULT '' NOT NULL;