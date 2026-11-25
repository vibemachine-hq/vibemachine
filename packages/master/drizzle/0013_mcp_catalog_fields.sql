ALTER TABLE `mcp_catalog` ADD `description` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `providers` text DEFAULT '["claude","codex"]' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `env` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_catalog` ADD `builtin` integer DEFAULT false NOT NULL;